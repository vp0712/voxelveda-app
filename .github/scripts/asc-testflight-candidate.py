#!/usr/bin/env python3
"""Bounded GET-only ASC reader for the fixed Voxel Veda 1.1.1 (4) candidate.

Loaded only from the exact isolated operations workflow commit. No upload,
review submission, build selection, tester or distribution operations exist.
"""


def main(mode):
    if mode not in ('duplicate-precheck', 'status'):
        raise SystemExit('Select a supported fixed candidate read operation.')
    MODE = mode
    import base64,datetime,json,os,pathlib,re,subprocess,tempfile,time,urllib.error,urllib.parse,urllib.request

    APP_ID='6822991795'
    BUNDLE='com.voxelveda.app'
    API='https://api.appstoreconnect.apple.com'
    MAX_PAGES=20
    MAX_RECORDS=4000
    MAX_REQUESTS=60
    P256_ORDER=int('ffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551',16)
    APP_PARAMETERS={'fields[apps]':'bundleId'}
    PRERELEASE_PARAMETERS={'fields[preReleaseVersions]':'version,platform'}
    BETA_PARAMETERS={'fields[buildBetaDetails]':'internalBuildState,externalBuildState'}
    BUILD_PARAMETERS={'filter[app]':APP_ID,'include':'app,preReleaseVersion',
        'fields[builds]':'version,uploadedDate,expired,processingState,app,preReleaseVersion',
        'fields[apps]':'bundleId','fields[preReleaseVersions]':'version,platform','sort':'-uploadedDate','limit':'200'}
    STORE_PARAMETERS={'filter[platform]':'IOS',
        'fields[appStoreVersions]':'versionString,platform,appStoreState,downloadable','limit':'200'}

    class InventoryError(Exception):
        def __init__(self,code,http_status=None,provider_codes=None):
            self.code,self.http_status,self.provider_codes=code,http_status,provider_codes or []

    def require(condition,code):
        if not condition: raise InventoryError(code)

    def b64url(value):
        return base64.urlsafe_b64encode(value).rstrip(b'=').decode('ascii')

    def jose_signature(der):
        require(len(der)>=8 and der[0]==0x30 and der[1]==len(der)-2 and der[1]<128,'INVALID_LOCAL_ES256_SIGNATURE')
        offset=2
        values=[]
        for _ in range(2):
            require(offset+2<=len(der) and der[offset]==2,'INVALID_LOCAL_ES256_SIGNATURE')
            size=der[offset+1];offset+=2
            raw=der[offset:offset+size];offset+=size
            require(1<=size<=33 and len(raw)==size and not raw[0]&0x80,'INVALID_LOCAL_ES256_SIGNATURE')
            require(not(size>1 and raw[0]==0 and raw[1]<128),'INVALID_LOCAL_ES256_SIGNATURE')
            value=int.from_bytes(raw,'big')
            require(0<value<P256_ORDER,'INVALID_LOCAL_ES256_SIGNATURE')
            values.append(value.to_bytes(32,'big'))
        require(offset==len(der),'INVALID_LOCAL_ES256_SIGNATURE')
        return b''.join(values)

    def team_jwt(private,key_id,issuer):
        now=int(time.time())
        encode=lambda value:b64url(json.dumps(value,separators=(',',':'),sort_keys=True).encode())
        unsigned=(encode({'alg':'ES256','kid':key_id,'typ':'JWT'})+'.'+
                  encode({'iss':issuer,'iat':now,'exp':now+300,'aud':'appstoreconnect-v1'})).encode('ascii')
        result=subprocess.run(['openssl','dgst','-sha256','-sign',str(private)],input=unsigned,capture_output=True)
        require(result.returncode==0,'LOCAL_ASC_TOKEN_SIGNING_FAILED')
        return unsigned.decode()+'.'+b64url(jose_signature(result.stdout))

    class NoRedirect(urllib.request.HTTPRedirectHandler):
        def redirect_request(self,req,fp,code,msg,headers,newurl): return None

    def query_url(path,parameters=None):
        return API+path+('?' + urllib.parse.urlencode(parameters) if parameters else '')

    def safe_url(url):
        parts=urllib.parse.urlsplit(url)
        require(parts.scheme=='https' and parts.netloc=='api.appstoreconnect.apple.com' and not parts.fragment,
                'UNEXPECTED_API_URL')
        parameters=urllib.parse.parse_qs(parts.query,keep_blank_values=True)
        require(not any('tester' in value.lower() for name,values in parameters.items() for value in [name,*values]),
                'TESTER_DATA_REQUEST_FORBIDDEN')
        paginated=False
        if parts.path=='/v1/builds':
            expected=BUILD_PARAMETERS;paginated=True
        elif parts.path==f'/v1/apps/{APP_ID}/appStoreVersions':
            expected=STORE_PARAMETERS;paginated=True
        elif MODE=='status' and re.fullmatch(r'/v1/builds/[A-Za-z0-9-]{1,100}/buildBetaDetail',parts.path):
            expected=BETA_PARAMETERS
        elif parts.path==f'/v1/apps/{APP_ID}':
            expected=APP_PARAMETERS
        else:
            require(re.fullmatch(r'/v1/preReleaseVersions/[A-Za-z0-9-]{1,100}',parts.path),'UNEXPECTED_API_PATH')
            expected=PRERELEASE_PARAMETERS
        require(set(parameters)-({'cursor'} if paginated else set())==set(expected) and
                all(parameters.get(name)==[value] for name,value in expected.items()),'INVENTORY_QUERY_SCOPE_CHANGED')
        if 'cursor' in parameters:
            require(len(parameters['cursor'])==1 and re.fullmatch(r'[A-Za-z0-9_~.+=/-]{1,2048}',parameters['cursor'][0]),
                    'INVALID_PAGINATION_CURSOR')
        return url

    def numeric(value):
        require(isinstance(value,str) and re.fullmatch(r'[0-9]{1,9}(?:\.[0-9]{1,9}){0,2}',value),
                'UNSUPPORTED_VERSION_OR_BUILD_FORMAT')
        parts=tuple(map(int,value.split('.')))
        return parts+(0,)*(3-len(parts))

    def enum(value):
        return value if isinstance(value,str) and re.fullmatch(r'[A-Z][A-Z0-9_]{0,99}',value) else None

    env=os.environ
    output=pathlib.Path(env['RUNNER_TEMP'])/({'duplicate-precheck':'voxel-ios-1-1-1-4-duplicate-check',
        'status':'voxel-ios-1-1-1-4-processing'}[MODE])
    output.mkdir(mode=0o700,exist_ok=True)
    report={'appId':APP_ID,'bundleId':BUNDLE,'status':'not-queried','appIdentityVerified':False,
            'inventoryComplete':False,'buildInventoryComplete':False,'appStoreVersionInventoryComplete':False,
            'totalAppBuildRecords':None,'totalIosBuildRecords':None,'totalIosAppStoreVersionRecords':None,
            'highestObservedIosBuild':None,'highestBuildByMarketingVersion':{},'iosBuilds':[],'appStoreVersions':[],
            'mutationsPerformed':False,'testerDataRead':False,'versionSelectionPerformed':False,
            'providerContactAttempted':False,'requestsPerformed':0,'paginationBounds':{'pagesPerCollection':MAX_PAGES,
            'recordsPerCollection':MAX_RECORDS,'requests':MAX_REQUESTS,'seconds':120}}
    deadline=time.monotonic()+120

    def save():
        report['observedAt']=datetime.datetime.now(datetime.timezone.utc).isoformat()
        (output/('duplicate-check.json' if MODE=='duplicate-precheck' else 'processing.json')).write_text(json.dumps(report,indent=2)+'\n')

    save()
    failed=False
    try:
        key_id=env.get('IOS_ASC_API_KEY_ID','')
        issuer=env.get('IOS_ASC_API_ISSUER_ID','')
        require(re.fullmatch(r'[A-Z0-9]{10}',key_id) and
                re.fullmatch(r'[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}',issuer),
                'APP_STORE_CONNECT_TEAM_KEY_BINDINGS_INVALID')
        encoded=''.join(env.get('IOS_ASC_API_PRIVATE_KEY_BASE64','').split())
        require(0<len(encoded)<32768,'APP_STORE_CONNECT_PRIVATE_KEY_BINDING_INVALID')
        try: key_bytes=base64.b64decode(encoded,validate=True)
        except Exception: raise InventoryError('APP_STORE_CONNECT_PRIVATE_KEY_BASE64_INVALID')
        require(key_bytes.startswith(b'-----BEGIN PRIVATE KEY-----') and len(key_bytes)<16384,
                'APP_STORE_CONNECT_PRIVATE_KEY_FORMAT_INVALID')
        with tempfile.TemporaryDirectory(prefix='voxel-asc-inventory-',dir=env['RUNNER_TEMP']) as folder:
            private=pathlib.Path(folder)/'AuthKey.p8'
            private.write_bytes(key_bytes);private.chmod(0o600)
            token=team_jwt(private,key_id,issuer)
            opener=urllib.request.build_opener(NoRedirect())

            def get(url):
                safe_url(url)
                remaining=deadline-time.monotonic()
                require(remaining>0 and report['requestsPerformed']<MAX_REQUESTS,'INVENTORY_REQUEST_OR_TIME_BOUND_REACHED')
                report['requestsPerformed']+=1
                report['providerContactAttempted']=True
                request=urllib.request.Request(url,method='GET',headers={'Authorization':'Bearer '+token,'Accept':'application/json'})
                try:
                    with opener.open(request,timeout=min(15,remaining)) as response:
                        body=response.read(2*1024*1024+1)
                        require(len(body)<=2*1024*1024,'API_RESPONSE_TOO_LARGE')
                        page=json.loads(body)
                        require(isinstance(page,dict),'API_RESPONSE_INVALID')
                        return page
                except urllib.error.HTTPError as error:
                    try:
                        raw=json.loads(error.read(65536))
                        codes=[item['code'] for item in raw.get('errors',[]) if isinstance(item,dict) and
                               isinstance(item.get('code'),str) and re.fullmatch(r'[A-Z0-9_.:-]{1,100}',item['code'])]
                    except Exception: codes=[]
                    raise InventoryError('APP_STORE_CONNECT_HTTP_ERROR',error.code,codes)
                except InventoryError: raise
                except Exception: raise InventoryError('APP_STORE_CONNECT_NETWORK_OR_JSON_ERROR')

            def collection(url,resource_type):
                records=[];seen_urls=set();seen_ids=set();provider_total=None
                collection_path=urllib.parse.urlsplit(url).path
                while url:
                    require(url not in seen_urls and len(seen_urls)<MAX_PAGES,'INCOMPLETE_OR_LOOPING_PAGINATION')
                    require(urllib.parse.urlsplit(url).path==collection_path,'PAGINATION_RESOURCE_CHANGED')
                    seen_urls.add(url)
                    page=get(url)
                    data=page.get('data')
                    require(isinstance(data,list),'INVALID_COLLECTION_RESPONSE')
                    total=page.get('meta',{}).get('paging',{}).get('total')
                    if total is not None:
                        require(type(total) is int and 0<=total<=MAX_RECORDS,'COLLECTION_RECORD_BOUND_REACHED')
                        require(provider_total is None or provider_total==total,'INVENTORY_CHANGED_DURING_READ')
                        provider_total=total
                    included={(item.get('type'),item.get('id')):item for item in page.get('included',[]) if isinstance(item,dict)}
                    for item in data:
                        require(isinstance(item,dict) and item.get('type')==resource_type and
                                re.fullmatch(r'[A-Za-z0-9-]{1,100}',item.get('id','')) and item['id'] not in seen_ids,
                                'INVALID_OR_DUPLICATE_COLLECTION_RECORD')
                        seen_ids.add(item['id']);records.append((item,included))
                        require(len(records)<=MAX_RECORDS,'COLLECTION_RECORD_BOUND_REACHED')
                    url=page.get('links',{}).get('next')
                    require(url is None or isinstance(url,str) and bool(url),'INVALID_PAGINATION_LINK')
                require(provider_total is None or len(records)==provider_total,'INCOMPLETE_COLLECTION_TOTAL')
                return records

            app=get(query_url('/v1/apps/'+APP_ID,APP_PARAMETERS)).get('data',{})
            require(app.get('type')=='apps' and app.get('id')==APP_ID and app.get('attributes',{}).get('bundleId')==BUNDLE,
                    'APP_ID_AND_BUNDLE_MISMATCH')
            report['appIdentityVerified']=True
            report.update(marketingVersion='1.1.1',buildNumber='4',candidateVisible=False,processingValid=False,
                          internalBuildState=None,externalBuildState=None,testerAvailabilityVerified=False,physicalInstallVerified=False,
                          physicalPushReceiptVerified=False,sourceIdentityVerifiedByApple=False)
            builds=collection(query_url('/v1/builds',BUILD_PARAMETERS),'builds')
            ios_builds=[];prereleases={}
            for item,included in builds:
                attributes=item.get('attributes',{});relations=item.get('relationships',{})
                app_ref=relations.get('app',{}).get('data') or {}
                pre_ref=relations.get('preReleaseVersion',{}).get('data') or {}
                require(app_ref.get('type')=='apps' and app_ref.get('id')==APP_ID and
                        pre_ref.get('type')=='preReleaseVersions' and re.fullmatch(r'[A-Za-z0-9-]{1,100}',pre_ref.get('id','')),
                        'BUILD_RELATIONSHIP_IDENTITY_MISMATCH')
                pre_id=pre_ref['id']
                pre=included.get(('preReleaseVersions',pre_id)) or prereleases.get(pre_id)
                if pre is None:
                    pre=get(query_url('/v1/preReleaseVersions/'+pre_id,PRERELEASE_PARAMETERS)).get('data',{})
                require(pre.get('type')=='preReleaseVersions' and pre.get('id')==pre_id,'PRERELEASE_IDENTITY_MISMATCH')
                prereleases[pre_id]=pre
                platform=pre.get('attributes',{}).get('platform')
                require(enum(platform) is not None,'BUILD_PLATFORM_UNAVAILABLE')
                if platform!='IOS': continue
                marketing=pre.get('attributes',{}).get('version');build=attributes.get('version')
                numeric(marketing);numeric(build)
                require(type(attributes.get('expired')) is bool and enum(attributes.get('processingState')) is not None,
                        'BUILD_STATUS_UNAVAILABLE')
                ios_builds.append({'marketingVersion':marketing,'buildNumber':build,
                                   'processingState':enum(attributes.get('processingState')),'expired':attributes['expired']})
            report['buildInventoryComplete']=True
            versions=collection(query_url(f'/v1/apps/{APP_ID}/appStoreVersions',STORE_PARAMETERS),'appStoreVersions')
            store_versions=[]
            for item,_ in versions:
                attributes=item.get('attributes',{})
                version=attributes.get('versionString');numeric(version)
                require(attributes.get('platform')=='IOS' and enum(attributes.get('appStoreState')) is not None and
                        type(attributes.get('downloadable')) is bool,'STORE_VERSION_STATUS_UNAVAILABLE')
                store_versions.append({'version':version,'appStoreState':enum(attributes['appStoreState']),
                                       'downloadable':attributes['downloadable']})
            report['appStoreVersionInventoryComplete']=True
            highest={}
            for item in ios_builds:
                version,build=item['marketingVersion'],item['buildNumber']
                if version not in highest or numeric(build)>numeric(highest[version]): highest[version]=build
            report.update(status='inventory-complete',inventoryComplete=True,totalAppBuildRecords=len(builds),
                totalIosBuildRecords=len(ios_builds),totalIosAppStoreVersionRecords=len(store_versions),
                highestObservedIosBuild=max((item['buildNumber'] for item in ios_builds),key=numeric,default=None),
                highestBuildByMarketingVersion={version:highest[version] for version in sorted(highest,key=numeric)},
                iosBuilds=sorted(ios_builds,key=lambda item:(numeric(item['marketingVersion']),numeric(item['buildNumber']))),
                appStoreVersions=sorted(store_versions,key=lambda item:numeric(item['version'])))

            if MODE=='status':
                candidates=[]
                for item,_ in builds:
                    relations=item['relationships'];pre_id=relations['preReleaseVersion']['data']['id']
                    attributes=prereleases[pre_id]['attributes']
                    if attributes['platform']=='IOS' and numeric(attributes['version'])==numeric('1.1.1') and numeric(item['attributes']['version'])==numeric('4'):
                        candidates.append(item)
                require(len(candidates)<=1,'AMBIGUOUS_EXACT_CANDIDATE')
                report.update(status='candidate-not-visible',candidateVisible=bool(candidates))
                if candidates:
                    selected=candidates[0];processing=enum(selected['attributes']['processingState'])
                    report.update(status='candidate-processing-'+processing.lower(),processingState=processing,processingValid=processing=='VALID',
                                  expired=selected['attributes']['expired'])
                    try:
                        detail=get(query_url('/v1/builds/'+selected['id']+'/buildBetaDetail',BETA_PARAMETERS)).get('data',{})
                        require(detail.get('type')=='buildBetaDetails','BETA_DETAIL_IDENTITY_UNAVAILABLE')
                        attributes=detail.get('attributes',{})
                        report.update(internalBuildState=enum(attributes.get('internalBuildState')),externalBuildState=enum(attributes.get('externalBuildState')))
                    except InventoryError as error:
                        report['betaDetailLookup']={'code':error.code,'httpStatus':error.http_status,'providerCodes':error.provider_codes}
    except InventoryError as error:
        report.update(status='lookup-failed',error={'code':error.code,'httpStatus':error.http_status,'providerCodes':error.provider_codes})
        failed=True
    except Exception:
        report.update(status='lookup-failed',error={'code':'LOCAL_INVENTORY_CHECK_FAILED'})
        failed=True
    finally:
        save()
    if MODE=='duplicate-precheck':
        target=pathlib.Path(env['RUNNER_TEMP'])/'voxel-ios-submit-evidence'/'result.json'
        proof=json.loads(target.read_text())
        highest=report.get('highestObservedIosBuild')
        passed=not failed and report.get('inventoryComplete') is True and highest is not None and numeric('3')<=numeric(highest)<numeric('4')
        proof.update(providerReadContactAttempted=report['providerContactAttempted'],duplicateCheckComplete=report['inventoryComplete'],
                     duplicateCheckPassed=passed,duplicateCheckObservedAt=report['observedAt'],highestObservedIosBuild=highest)
        if not passed:
            proof['status']='blocked-existing-or-unverified-build'
            proof['duplicateCheckError']=report.get('error',{'code':'EXISTING_NEWER_OR_UNEXPECTED_BUILD_BASELINE'})
            failed=True
        target.write_text(json.dumps(proof,indent=2)+'\n')
        print('Fresh GET-only iOS inventory permits this candidate.' if passed else 'Fresh inventory does not permit this candidate; no upload was invoked.')
    else:
        print(json.dumps(report,indent=2))
        print('GET-only exact 1.1.1 (4) status; no upload, review, build-selection, tester or distribution changes. Processing is separate from tester access and physical installation.')
    if failed: raise SystemExit(1)


if __name__ == '__main__':
    import argparse
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('mode', choices=('duplicate-precheck', 'status'))
    main(parser.parse_args().mode)
